"""`waymark recipes`: pick, fill in, run or schedule a recipe, and read its receipt (#94), or what a strategy found (#330). Same API as the console."""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo
from urllib.parse import quote, urlencode

from ..cli_format import TABLE_FORMATS, write_output
from ..cli_input import json_source
from .watch_receipt import MANUAL, ending, recipe_run, saved_schedule

EFFECTS = ["read", "draft", "publish", "delete", "pay"]
KINDS = ["lists", "accounts", "words", "prices", "pages"]
MARKS = {"done": "✓", "running": "…", "gated": "⏸", "failed": "✗", "stopped": "■", "waiting": " "}


def add_recipes_parser(sub: Any) -> None:
    p = sub.add_parser("recipes", help="automations you can pick, fill in, run or schedule, and their receipts")
    ops = p.add_subparsers(dest="operation")
    p.set_defaults(site=None, effect=None, q=None)
    listing = ops.add_parser("list", help="recipes on offer and installed (the same without an operation)")
    listing.add_argument("--site", help="only those that open this site")
    listing.add_argument("--effect", choices=EFFECTS, help="only those that go this far")
    listing.add_argument("--q", help="words in the name or description")
    for name, text in (("show", "what to fill in, an example that works, and its last runs"), ("install", "install it with the permissions it asks for")):
        ops.add_parser(name, help=text).add_argument("id")
    for name in ("run", "schedule"):
        op = ops.add_parser(name, help="run it now" if name == "run" else "run it on a schedule")
        op.add_argument("id")
        add_inputs(op)
        op.add_argument("--profile", help="the profile that is signed in to its site (default when omitted)")
        op.add_argument("--grant", choices=EFFECTS[2:], help="allow this run or schedule to go this far; without it a run stops at the draft")
        op.add_argument("--limit-minutes", type=int, metavar="N", help="the time for the whole run, for a long list; without it each phase keeps to its own budget")
        if name == "run":
            op.add_argument("--again", action="store_true", help="do it once more although it was done")
            op.add_argument("--no-wait", action="store_true", help="answer once the run has started")
        else:
            op.add_argument("--when", metavar="WORDS", help="in words, instead of --time, --days and --every: \"every day 08:30\", \"Mon-Fri 9:00\", \"every 2 hours\"")
            op.add_argument("--time", default="09:00", help="HH:MM (default 09:00)")
            op.add_argument("--days", default="1,2,3,4,5,6,7", help="days of the week, 1 = Monday (default every day)")
            op.add_argument("--timezone", help="default: Waymark's reader time zone")
            op.add_argument("--every", metavar="6h|2d", help="a fixed interval instead of a time of day")
            op.add_argument("--name")
            add_covers(op)
    runs = ops.add_parser("runs", help="receipts, newest first")
    runs.add_argument("--recipe")
    runs.add_argument("--run", help="one receipt")
    add_file(runs, "with --run: all it read, one row for each thing")
    data = ops.add_parser("data", help="what the strategies have read up to now, newest first")
    data.add_argument("--kind", choices=KINDS, help="only of the hot lists, the accounts, and so on")
    data.add_argument("--site", help="of this site, e.g. douyin.com")
    data.add_argument("--text", action="append", help="with these words in it; several times: with one of them")
    data.add_argument("--of", help="of this account, list or word")
    data.add_argument("--since", metavar="DATE", help="read since then, e.g. 2026-12-01")
    data.add_argument("--limit", type=int, help="so many rows (default 100, and all of them as a table)")
    add_file(data, "as a table")
    resume = ops.add_parser("resume", help="continue a run where it stopped")
    resume.add_argument("run")
    add_inputs(resume)
    resume.add_argument("--grant", choices=EFFECTS[2:])
    resume.add_argument("--phase", help="after 'may already have happened': the phase you looked at")
    resume.add_argument("--happened", choices=["yes", "no"], help="whether it had happened on the site")
    ops.add_parser("stop", help="stop a run, or give up one that waits at its draft; what it did stays done").add_argument("run")
    ops.add_parser("log", help="what the script of a run has said, line by line").add_argument("run")
    allowing = ops.add_parser("allow", help="allow a schedule what was changed since you allowed it, and let the run that waits at its draft go on; of a schedule without a grant only that run")
    allowing.add_argument("schedule")
    allowing.add_argument("--yes", action="store_true", help="without the question")
    add_covers(allowing)
    ungrant = ops.add_parser("ungrant", help="take a schedule's grant away; one that needs it is turned off")
    ungrant.add_argument("schedule")
    adding = ops.add_parser("add", help="make an automation of a script: a .py, .js, .ps1, .sh or .bat file, or the whole command line that starts it")
    adding.add_argument("script", nargs="+", help="the file, or in quotes the command line, e.g. \"python D:\\\\kit\\\\run.py trends --day 3\"")
    adding.add_argument("--id", help="change this automation. Without it the same line changes the one that has it, and another command or other words of a script make one of their own")
    adding.add_argument("--name", help="what it is called (default: what the script says of itself, or the name of the file)")
    adding.add_argument("--about", help="what it does, in a sentence or two")
    adding.add_argument("--input", action="append", default=[], metavar="NAME=VALUE", help="what a field of its form begins with")
    adding.add_argument("--python", metavar="FILE", help="the Python, Node or shell to run it with, where the usual one is not meant")
    adding.add_argument("--effect", choices=EFFECTS[1:], help="what it can do that cannot be taken back; schedules then ask for your grant (default draft: nothing of that kind)")
    adding.add_argument("--limit-minutes", type=int, metavar="N", help="when a run is ended at the latest (default 60)")
    adding.add_argument("--when", metavar="WORDS", help="schedule it too, in words: \"every day 08:30\", \"Mon-Fri 9:00\", \"every 2 hours\"")
    adding.add_argument("--run", action="store_true", help="run it now")
    adding.add_argument("--check", action="store_true", help="only say what would be added")
    ops.add_parser("remove", help="take an automation and its schedules away").add_argument("id")
    save = ops.add_parser("save-script", help="save a saved script as a recipe and install it")
    save.add_argument("script")
    save.add_argument("--id")
    save.add_argument("--name")
    save.add_argument("--keep", help="script inputs that stay inputs, comma separated (default: all)")
    save.add_argument("--value", action="append", default=[], metavar="NAME=VALUE", help="a fixed value for an input that does not stay one")


def add_file(parser: argparse.ArgumentParser, what: str) -> None:
    parser.add_argument("--format", choices=TABLE_FORMATS, help=f"{what}, to standard output (xlsx needs --out)")
    parser.add_argument("--out", metavar="FILE", help="the same as a file: .xlsx has every table on a sheet of its own, .csv the main one; .json and .md have all of them")


def file_format(args: argparse.Namespace) -> str | None:
    ending = Path(args.out).suffix.lower().lstrip(".") if args.out else ""
    if args.out and not args.format and ending not in TABLE_FORMATS:
        raise SystemExit(f"--out {args.out}: end the name in .xlsx, .csv, .json or .md, or say --format")
    if args.format == "xlsx" and not args.out:
        raise SystemExit("--format xlsx: a workbook is no text for the terminal. Name the file: --out found.xlsx")
    return args.format or ending or None


def sent(content: bytes, out: str | None) -> str:
    if not out:
        return content.decode("utf-8")
    path = Path(out).expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)
    write_output(str(path), [content])
    return f"Written: {path.resolve()}"


def add_covers(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--covers", choices=["content", "any"], help="what your grant is for: the inputs and the account as they are now, so that what an agent changes later waits for you (content, the default), or whatever is put in (any)")


def allow(client: Any, args: argparse.Namespace, as_json: bool) -> Any:
    """What waits is shown before it is allowed, and only that is allowed: the revision says which it was."""
    plan = next((item for item in client.api("schedules").get("items", []) if item["id"] == args.schedule), None)
    recipe = (plan or {}).get("recipe") or {}
    grant, look = recipe.get("grant"), (plan or {}).get("look") or {}
    if not grant and not look.get("run"):
        raise SystemExit(f"allow {args.schedule}: no schedule with this id has a grant, and no run of it waits at its draft. Give a grant with waymark recipes schedule … --grant, or in the console with Edit.")
    if not grant and args.covers:
        raise SystemExit(f"allow {args.schedule}: --covers goes with a grant. This schedule has none, so only the run that waits is allowed.")
    effect = grant["effect"] if grant else recipe["effects"]
    lines = [look.get("said") or f"{plan['name']}: nothing was changed since you allowed it."]
    for one in [*(look.get("changed") or []), *(look.get("open") or [])]:
        lines += [f"  {one['name']}", *([f"    was: {one['was']}"] if one.get("was") else []), f"    now: {one.get('is') or '(empty, or a password)'}"]
    if not args.yes:
        print("\n".join(lines), file=sys.stderr)
        if not sys.stdin.isatty() or input(f"Allow {'it' if grant else 'this run'} to {effect}? [y/N] ").strip().lower() not in ("y", "yes"):
            raise SystemExit("Nothing was allowed. Answer y in a terminal, or say --yes.")
    client.headers["X-Waymark-Local-Settings"] = "cli"
    body = {"effect": effect, "covers": args.covers or "content" if grant else "run", "revision": plan["revision"], "go": look.get("run"), "via": "cli"}
    done = client.api(f"recipes/schedules/{quote(args.schedule)}/grant", {key: value for key, value in body.items() if value is not None})
    return done if as_json else f"Allowed: {plan['name']}" + (". The run that waited goes on: waymark schedules runs " + args.schedule if done.get("goesOn") else "")


def add_inputs(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--input", action="append", default=[], metavar="NAME=VALUE", help="an input; a list with commas between its entries, e.g. sites=youtube.com,bilibili.com")
    parser.add_argument("--inputs", metavar="FILE", help="all inputs as a JSON object, or - for stdin")


def inputs_of(args: argparse.Namespace) -> dict[str, Any]:
    values: dict[str, Any] = dict(json_source(None, args.inputs, "inputs")) if getattr(args, "inputs", None) else {}
    for item in args.input:
        name, sep, raw = item.partition("=")
        if not sep:
            raise SystemExit(f"--input {item}: write NAME=VALUE")
        try:
            values[name] = json.loads(raw) if raw[:1] in "[{" or raw in ("true", "false") or raw.lstrip("-").replace(".", "", 1).isdigit() else raw
        except ValueError:
            values[name] = raw
    return values


def cell(value: Any, most: int = 60) -> str:
    text = "" if value is None else str(value)
    return text if len(text) <= most else text[:most - 1] + "…"


def clock(value: Any, exact: Any = None, zone: str = "") -> str:
    """Use the reader's clock without adding precision to a date."""
    text = str(value or "")
    signs = {"year": 4, "month": 7, "day": 10}.get(str(exact))
    if signs or "T" not in text:
        return text[:signs]
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(ZoneInfo(zone) if zone else None).strftime("%Y-%m-%d %H:%M")
    except (ValueError, KeyError, OSError):
        return text


def next_run(at: str, zone: str) -> str:
    """The next run by the clock the schedule goes by, or else by this computer's, with how far that is from UTC."""
    try:
        return datetime.fromisoformat(at.replace("Z", "+00:00")).astimezone(ZoneInfo(zone)).strftime("%Y-%m-%d %H:%M")
    except (ValueError, KeyError, OSError):  # Windows has no list of time zones unless one was installed.
        return datetime.fromisoformat(at.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M by the clock of this computer (UTC%z)")


COUNTED = ("price", "views", "likes", "comments", "score", "heat")


def collected_text(row: dict[str, Any], zone: str = "") -> str:
    """One line for one reading: when it was read, where, what, when it was published, and what was counted."""
    counts = [f"{name} {row[name]:,}" + (f" {row['currency']}" if name == "price" and row.get("currency") else "")
              for name in COUNTED if isinstance(row.get(name), (int, float)) and not isinstance(row.get(name), bool)]
    of = cell(row.get("of")) + (f" #{row['rank']}" if row.get("list") == "hot.list" and row.get("rank") else "")
    published = f"published {clock(row['published'], row.get('publishedTo'), zone)}" if row.get("published") else ""
    return " · ".join(filter(None, [clock(row["readAt"], zone=zone), row["site"], of, cell(row.get("title") or row.get("text")), published, *counts, str(row.get("url") or "")]))


def field_text(name: str, field: dict[str, Any], needed: bool) -> tuple[list[str], str]:
    """What one input is, and an example of it."""
    many = field.get("type") == "array"
    choices, default = field.get("enum") or (field.get("items") or {}).get("enum") or [], field.get("default")
    facts = [{"array": "list", "boolean": "true or false", "string": "text"}.get(field.get("type"), field.get("type") or "text"), "needed" if needed else "", f"without it {json.dumps(default, ensure_ascii=False)}" if default not in (None, "") else ""]
    said = ". ".join(part.rstrip(".") for part in (field.get("title") or "", field.get("description") or "") if part)
    value = ",".join(map(str, choices[:2] or ["…"])) if many else str(choices[0]) if choices else "https://…" if name == "links" else "…"
    return [f"  {name} ({', '.join(filter(None, facts))}): {said}", *([f"    {'one or more of' if many else 'one of'}: {', '.join(map(str, choices))}"] if choices else [])], f"--input '{name}={value}'"


def described(recipe: dict[str, Any]) -> str:
    """What somebody needs to fill it in. All of it, with what earlier runs found, is in --json."""
    form, name = recipe.get("inputs") or {}, recipe["id"]
    fields, needed = form.get("properties") or {}, form.get("required") or []
    state = "ready" if recipe.get("ready") else "installed" if recipe.get("installed") else f"not installed: waymark recipes install {name}"
    lines = [f"{name} {recipe['version']} · {recipe.get('name') or ''} · {'only reads' if recipe['effects'] == 'read' else 'goes as far as: ' + recipe['effects']} · {state}", recipe.get("description") or ""]
    parts = [(field, *field_text(field, fields[field], field in needed)) for field in form.get("order") or list(fields)]
    if parts:
        lines += ["", "Inputs, each as --input 'NAME=VALUE':", *(line for _, said, _ in parts for line in said)]
    if recipe["effects"] != "read":
        lines += ["", "Steps: " + ", ".join(f"{phase.get('title') or phase['name']} ({phase['effect']})" for phase in recipe.get("phases") or []), "Opens: " + ", ".join(recipe.get("sites") or [])]
    filled = " ".join(["", *(example for field, _, example in parts if field in needed)])
    lines += ["", f"Now:      waymark recipes run {name}{filled}", f"Each day: waymark recipes schedule {name}{filled} --time 09:00",
              "          (--every 6h instead of a time; --timezone Asia/Shanghai where that is not this computer's)"]
    runs = recipe.get("runs") or []
    if runs:
        lines += ["", "Last runs:", *(f"  {clock(run['startedAt'], zone=recipe.get('timezone', ''))} {run['status']}: {cell((run.get('report') or {}).get('summary') or (run.get('error') or {}).get('message'), 160)}\n    {run['run']}" for run in runs[:3])]
    return "\n".join(lines)


def scheduled_text(saved: dict[str, Any]) -> str:
    """When it runs, by whose clock, and whether what it finds reaches somebody."""
    plan = saved.get("schedule")
    if not plan:
        return json.dumps(saved, ensure_ascii=False)
    interval, days, often = plan.get("interval"), plan.get("days") or [], plan.get("said")
    if not often:  # an app of an earlier version
        often = f"every {interval['every']} {interval['unit']}" if interval else f"{'every day' if len(days) == 7 else 'on days ' + ', '.join(map(str, days)) + ' of the week'} at {plan['time']}"
        often += f" ({plan['timezone']})"
    lines = [f"Scheduled: {plan['name']}", f"  {often}" + (f"; next: {next_run(plan['nextAt'], plan['timezone'])}" if plan.get("nextAt") else ""), "  It runs while Waymark is open."]
    # A name that nobody chose says already what it is about.
    known = all(item in plan["name"] for item in saved.get("about") or [])
    return "\n".join(lines + ["  " + line for line in ending({**saved, "about": None} if known else saved)])


def run_line(receipt: dict[str, Any], zone: str = "") -> str:
    """One run in a list: when, what came of it, and its id."""
    said = (receipt.get("report") or {}).get("summary") or (receipt.get("error") or {}).get("message") or receipt.get("next") or ""
    return f"{clock(receipt.get('startedAt'), zone=zone)} · {receipt['recipe']['id']} · {receipt['status']}{': ' + cell(said, 200) if said else ''}\n  {receipt['run']}"


PREVIEW_ROWS = 20


def list_summary(receipt: dict[str, Any]) -> dict[str, Any]:
    """Count distinct topics in the receipt, independently of list rows, matches and related posts."""
    blocks = (receipt.get("report") or {}).get("blocks") or []
    topics = next((block.get("topics") for block in blocks if block.get("listReadings")), None)
    if not topics:
        return {}
    shown = next((len(block.get("rows") or []) for block in blocks if block.get("topicPreview")), 0)
    return {"topics": {**topics, "shown": shown}, **({"dataCommand": "waymark recipes data --kind lists"} if topics.get("fresh") == 0 else {})}


def receipt_json(receipt: dict[str, Any]) -> dict[str, Any]:
    return {**receipt, **recipe_run(receipt), **list_summary(receipt)}


def list_lines(report: dict[str, Any]) -> list[str]:
    boards = next((block for block in report.get("blocks") or [] if block.get("listReadings")), None)
    if not boards:
        return []
    counts = list_summary({"report": report})
    topics, zone, rows = counts.get("topics"), boards.get("timezone") or "", boards.get("rows") or []
    lines = [f"{topics['total']} distinct topics, {min(topics['shown'], PREVIEW_ROWS)} shown"] if topics else []
    if zone:
        lines.append(f"Lists ({zone})")
    for row in rows:
        state = row.get("kind", "")
        if state == "read" and "rows" in row:
            state += f" ({row['rows']} rows)"
        if row.get("comparedWith"):
            comparison = "no new entries since" if counts.get("dataCommand") else "compared with"
            state += f" · {comparison} {clock(row['comparedWith'], zone=zone)}"
        lines.append("  " + " · ".join(filter(None, [clock(row.get("at"), zone=zone), row.get("site"), row.get("list"), state])))
    if boards.get("total", len(rows)) > len(rows):
        lines.append(f"  … {boards['total'] - len(rows)} more lists")
    if counts.get("dataCommand"):
        lines.append(f"Saved readings, newest first · {counts['dataCommand']}")
    return lines


def columns_of(rows: list[Any]) -> list[dict[str, Any]]:
    """The rows of a script say themselves what they have."""
    names = dict.fromkeys(name for row in rows if isinstance(row, dict) for name in row)
    return [{"key": name, "link": name} if all(str(row.get(name) or "").startswith("http") for row in rows if isinstance(row, dict)) else {"key": name} for name in names]


def found_text(report: dict[str, Any], script: bool = False) -> list[str]:
    """The sentence of a strategy or a script and the tables one reads, each value with its name; those behind them are left to --format."""
    lines = [report["summary"], *list_lines(report)]
    for table in report.get("blocks") or []:
        rows = [row if isinstance(row, dict) else {"value": row} for row in table.get("rows") or []]
        columns = table.get("columns") or (columns_of(rows) if script else [])
        if table.get("detail") or not columns:
            continue
        total = table.get("total", len(rows))
        lines += ["", f"{table.get('title', '')} ({total})".strip()]
        linked, above = [column for column in columns if column.get("link")], set()
        for row in rows[:PREVIEW_ROWS]:
            # Two links in a row have the name of their column; one that stood in the row before, such as that of the topic, is not repeated.
            links = {row[column["link"]]: column.get("label") or column["key"] for column in reversed(linked) if row.get(column["link"])}
            shown = [f"\n    {name + ' ' if len(linked) > 1 else ''}{link}" for link, name in reversed(links.items()) if len(linked) == 1 or link not in above]
            above = set(links)
            # The first column says what the row is about. A passage gets lines of its own.
            values = [(column.get("label") or column["key"], cell(row.get(column["key"]))) for column in columns if column["key"] != "text" and column.get("link") != column["key"]]
            lines.append("  " + " · ".join(value if i == 0 else f"{label} {value}" for i, (label, value) in enumerate(values) if value) + "".join(shown))
            if row.get("text") and any(column["key"] == "text" for column in columns):
                lines += [f"    | {line}" for line in cell(row["text"], 1200).splitlines()]
        if total > min(len(rows), PREVIEW_ROWS):
            lines.append(f"  … {total - min(len(rows), PREVIEW_ROWS)} more")
    return lines


def script_text(receipt: dict[str, Any]) -> str:
    """What came of a script: its own words, its tables, what it left, and where the rest is."""
    run, report, error = receipt["run"], receipt.get("report"), receipt.get("error")
    lines = found_text(report, script=True) if report and report.get("summary") else []
    if receipt["status"] != "succeeded":
        lines = [f"{receipt['status']}: {(error or {}).get('message') or ''}".rstrip(": "), *([f"  {receipt['next']}"] if receipt.get("next") else []), *(["", *lines] if lines else [])]
    files = receipt.get("files") or []
    if files:
        lines += ["", "Files: " + ", ".join(f"{file['name']} ({file['bytes']:,} bytes)" for file in files)]
    more = [f"What it said: waymark recipes log {run}"] + ([f"All rows: waymark recipes runs --run {run} --out rows.csv"] if receipt.get("rows") else [])
    return "\n".join([*(lines or ["It ended well and said nothing."]), "", *more])


def receipt_text(receipt: dict[str, Any]) -> str:
    if receipt.get("programs"):
        return script_text(receipt)
    if receipt.get("report"):
        apart = [table["title"] for table in receipt["report"].get("blocks") or [] if table.get("apart")]
        said = f"All of it, {', '.join(apart)} on a sheet of its own" if apart else "All it read, one row each"
        # Lists say for each of them what it was compared with.
        stands = {} if list_summary(receipt).get("dataCommand") else recipe_run(receipt)
        return "\n".join(found_text(receipt["report"]) + ["", f"{said}: waymark recipes runs --run {receipt['run']} --out found.{'xlsx' if apart else 'csv'}", *ending(stands, clock)])
    lines = [f"{receipt['recipe']['id']} {receipt['recipe']['version']} · {receipt['status']} · run {receipt['run']} · profile {receipt['profile']}"]
    for phase in receipt.get("phases", []):
        took = f" {phase['ms'] / 1000:.1f} s" if phase.get("ms") else ""
        lines.append(f"  {MARKS.get(phase['status'], '?')} {phase.get('title') or phase['name']} ({phase['effect']}){took}{' – ' + phase['note'] if phase.get('note') else ''}")
    for check in receipt.get("checks", []):
        lines.append(f"  {'✓' if check['ok'] else '✗'} check {check['field']}" + ("" if check["ok"] else f": {json.dumps(check['actual'], ensure_ascii=False)}, expected {json.dumps(check['expected'], ensure_ascii=False)}"))
    for name, value in (receipt.get("fields") or {}).items():
        lines.append(f"  {name}: {value}")
    if receipt.get("rows"):
        lines.append(f"  rows: {receipt['rows']['count']}")
    for site, tally in (receipt.get("sites") or {}).items():
        lines.append(f"  {site}: {tally['read']} of {tally['due']} read, {tally['failed']} failed, {tally['refused']} refused, {tally['works']} works" + (f", missed: {'; '.join(tally['missed'][:5])}" if tally["missed"] else ""))
    if receipt.get("error"):
        lines.append(f"  {receipt['error']['message']}")
    if receipt.get("next"):
        lines.append(f"  next: {receipt['next']}")
    return "\n".join(lines + ending(recipe_run(receipt), clock))


def sites_text(sites: list[str]) -> str:
    return ", ".join(sites[:2]) + (f" +{len(sites) - 2}" if len(sites) > 2 else "")


def wait_for(client: Any, receipt: dict[str, Any]) -> dict[str, Any]:
    seen = receipt.get("phase")
    if receipt["status"] == "running":
        # First of all, for whoever ends this command before the run ends, as the shells of agents do after two minutes.
        print(f"… started. It goes on without this command: {recipe_run(receipt)['resultCommand']}", file=sys.stderr, flush=True)
    try:
        while receipt["status"] == "running":
            time.sleep(2)
            receipt = client.api(f"recipes/runs/{quote(receipt['run'])}")
            counted = receipt.get("counted")
            now = f"{counted['done']} of {counted['total']}" if counted else receipt.get("phase")
            if now != seen and now:
                seen = now
                print(f"… {seen}", file=sys.stderr)
    except KeyboardInterrupt:
        print(f"The run goes on in Waymark. waymark recipes stop {receipt['run']} stops it.", file=sys.stderr)
    return receipt


def exit_of(receipt: dict[str, Any]) -> int:
    """0 for a run that did its work, waits for a grant or goes on: a script that writes `&& send` must not send what was not read."""
    return 0 if receipt["status"] in ("succeeded", "gated", "running") else 1


def every(value: str, start: str) -> dict[str, Any]:
    unit = {"h": "hours", "d": "days"}.get(value[-1:])
    if not unit or not value[:-1].isdigit():
        raise SystemExit("--every: a number of hours or days, e.g. 6h or 2d")
    return {"unit": unit, "every": int(value[:-1]), "anchor": start}


def script_line(words: list[str]) -> str:
    """The script becomes its full path, as Waymark may have started in another folder. The rest of a command line stays as it is."""
    if len(words) == 1 and Path(words[0]).expanduser().is_file():
        return str(Path(words[0]).expanduser().resolve())
    line = words[0] if len(words) == 1 else " ".join(f'"{word}"' for word in words)
    for word in re.finditer(r'"([^"]+)"|[^\s"]+', line):
        path = Path(word[1] or word[0]).expanduser()
        if path.suffix and path.suffix.lower() != ".exe" and path.is_file():
            return f'{line[:word.start()]}"{path.resolve()}"{line[word.end():]}'
    return line


def draft_text(draft: dict[str, Any]) -> str:
    """What was read in the script: where it is, what it wants, and what to know before it runs by itself."""
    source, form = draft["source"], draft.get("inputs") or {}
    fields = form.get("properties") or {}
    lines = [f"{draft['name']} · {source.get('path') or source.get('file')}" + (f" · {draft['interpreter']}" if draft.get("interpreter") else ""), *([draft["description"]] if draft.get("description") else [])]
    if fields:
        lines += ["", "It wants to be told:", *(line for name in form.get("order") or list(fields) for line in field_text(name, fields[name], name in (form.get("required") or []))[0])]
    if draft.get("notes"):
        lines += ["", *(f"! {note['text']}" for note in draft["notes"])]
    return "\n".join(lines)


def add_script(client: Any, args: argparse.Namespace, as_json: bool) -> Any:
    draft = client.api("recipes/inspect", {"path": script_line(args.script)})
    given = {"id": args.id, "name": args.name, "description": args.about, "interpreter": args.python and str(Path(args.python).expanduser().resolve()), "effect": args.effect, "limitMinutes": args.limit_minutes}
    draft.update({key: value for key, value in given.items() if value})
    values = inputs_of(argparse.Namespace(inputs=None, input=args.input))
    for name, value in values.items():
        field = (draft["inputs"].get("properties") or {}).get(name)
        if field is None:
            raise SystemExit(f"--input {name}: the script has no such field. It has: {', '.join(draft['inputs'].get('properties') or {}) or 'none'}")
        field["default"] = value if field["type"] != "string" else str(value)
    if args.check:
        return draft if as_json else draft_text(draft)
    added = client.api("recipes/add", {"draft": draft, "via": "cli"})
    answer: dict[str, Any] = {**added, "draft": draft}
    if args.when or draft.get("when") and not args.run:
        answer["schedule"] = saved_schedule(client, client.api(f"recipes/{quote(added['id'])}/schedule", {"when": args.when or draft["when"], "via": "cli"}))
    if args.run:
        answer["run"] = wait_for(client, client.api(f"recipes/{quote(added['id'])}/run", {"via": "cli"}))
    if as_json:
        return answer
    lines = [draft_text(draft), "", f"Changed: {added['id']} {added['version']} (it was {added['was']})" if added.get("was") else f"Added: {added['id']} {added['version']}"]
    if "schedule" in answer:
        lines.append(scheduled_text(answer["schedule"]))
    if "run" in answer:
        lines += ["", receipt_text(answer["run"])]
    if "schedule" not in answer and "run" not in answer:
        lines += [f"  Run it:      waymark recipes run {added['id']}", f"  Schedule it: waymark recipes schedule {added['id']} --when \"every day 08:30\""]
    return "\n".join(lines)


def recipes(client: Any, args: argparse.Namespace, as_json: bool) -> Any:
    op = args.operation or "list"
    if op == "add":
        return add_script(client, args, as_json)
    if op == "remove":
        gone = client.api(f"recipes/{quote(args.id)}", method="DELETE")
        return gone if as_json else f"Removed: {args.id}" + (f", with {len(gone['schedules'])} of its schedules. They are in the trash of the schedules." if gone.get("schedules") else "")
    if op == "list":
        query = {key: value for key, value in (("site", args.site), ("effect", args.effect), ("q", args.q)) if value}
        found = client.api("recipes" + ("?" + urlencode(query) if query else ""))
        if as_json:
            return found
        rows = [f"{r['id']:<32} {r['version']:<8} {r['effects']:<8} {sites_text(r['sites']):<36} {'ready' if r.get('ready') else 'installed ' + r['installed']['version'] if r.get('installed') else 'not installed'}" for r in found["recipes"]]
        return "\n".join(rows) or "No recipes. Recipes come with Waymark, from plaza folders, or from waymark recipes save-script."
    if op == "show":
        recipe = client.api(f"recipes/{quote(args.id)}")
        return recipe if as_json else described(recipe)
    if op == "install":
        return client.api(f"recipes/{quote(args.id)}/install", {"via": "cli"})
    if op == "run":
        body = {"inputs": inputs_of(args), "profile": args.profile, "grant": args.grant, "again": args.again, "limitMinutes": args.limit_minutes, "via": "cli"}
        receipt = client.api(f"recipes/{quote(args.id)}/run", {key: value for key, value in body.items() if value not in (None, False)})
        receipt = receipt if args.no_wait else wait_for(client, receipt)
        args.exit_code = exit_of(receipt)
        if receipt.get("report") or args.id.startswith("watch."):
            return {**receipt_json(receipt), "alerts": MANUAL} if as_json else receipt_text(receipt) + "\n" + MANUAL["message"]
        return receipt_json(receipt) if as_json else receipt_text(receipt)
    if op == "schedule":
        times = {"when": args.when} if args.when else {"time": args.time, "days": [int(day) for day in args.days.split(",")]}
        body = {"inputs": inputs_of(args), "profile": args.profile, "grant": args.grant, "covers": args.covers if args.grant else None, **times,
                "timezone": args.timezone, "name": args.name, "limitMinutes": args.limit_minutes, "via": "cli", "interval": every(args.every, time.strftime("%Y-%m-%dT%H:%M:00.000Z", time.gmtime(time.time() // 60 * 60))) if args.every else None}
        saved = client.api(f"recipes/{quote(args.id)}/schedule", {key: value for key, value in body.items() if value is not None})
        answer = saved_schedule(client, saved)
        return answer if as_json else scheduled_text(answer)
    if op == "data":
        wanted = file_format(args)
        query = {key: value for key, value in (("kind", args.kind), ("site", args.site), ("text", args.text), ("of", args.of), ("since", args.since), ("limit", args.limit), ("format", wanted)) if value}
        address = "recipes/collected?" + urlencode(query, doseq=True)
        if wanted:
            return sent(client.file(address), args.out)
        result = client.api(address)
        rows, zone = result["rows"], result.get("timezone", "")
        return rows if as_json else "\n".join(collected_text(row, zone) for row in rows) or ("Nothing of that was collected." if query else "Nothing was collected yet.")
    if op == "runs":
        wanted = file_format(args)
        if wanted and not args.run:
            raise SystemExit("--format and --out go with --run")
        if wanted:
            return sent(client.file(f"recipes/runs/{quote(args.run)}?format={wanted}"), args.out)
        if args.run:
            receipt = client.api(f"recipes/runs/{quote(args.run)}")
            return receipt_json(receipt) if as_json else receipt_text(receipt)
        found = client.api("recipes/runs" + (f"?recipe={quote(args.recipe)}" if args.recipe else ""))
        return found if as_json else "\n".join(run_line(run, found.get("timezone", "")) for run in found["runs"]) or "No runs yet."
    if op == "resume":
        if bool(args.phase) != bool(args.happened):
            raise SystemExit("resume: --phase and --happened go together")
        body = {"inputs": inputs_of(args), "grant": args.grant, "via": "cli", **({"looked": {"phase": args.phase, "happened": args.happened == "yes"}} if args.phase else {})}
        receipt = wait_for(client, client.api(f"recipes/runs/{quote(args.run)}/resume", {key: value for key, value in body.items() if value is not None}))
        args.exit_code = exit_of(receipt)
        return receipt_json(receipt) if as_json else receipt_text(receipt)
    if op == "stop":
        return client.api(f"recipes/runs/{quote(args.run)}/stop", {"via": "cli"})
    if op == "log":
        said = client.api(f"recipes/runs/{quote(args.run)}/log")
        return said if as_json else (f"… {said['more']:,} bytes before this\n" if said.get("more") else "") + (said["text"].rstrip("\n") or "It has said nothing.")
    if op == "allow":
        return allow(client, args, as_json)
    if op == "ungrant":
        return client.api(f"recipes/schedules/{quote(args.schedule)}/grant", {"effect": None, "via": "cli"})
    values = dict(item.partition("=")[::2] for item in args.value)
    body = {"script": args.script, "id": args.id, "name": args.name, "inputs": args.keep.split(",") if args.keep else None, "values": values or None, "via": "cli"}
    return client.api("recipes/from-script", {key: value for key, value in body.items() if value is not None})
