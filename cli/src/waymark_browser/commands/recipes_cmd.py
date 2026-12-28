"""`waymark recipes`: pick, fill in, run or schedule a recipe, and read its receipt (#94), or what a strategy found (#330). Same API as the console."""
from __future__ import annotations

import argparse
import json
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo
from urllib.parse import quote, urlencode

from ..cli_format import TABLE_FORMATS, write_output
from ..cli_input import json_source
from .watch_receipt import MANUAL, saved_schedule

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
            op.add_argument("--time", default="09:00", help="HH:MM (default 09:00)")
            op.add_argument("--days", default="1,2,3,4,5,6,7", help="days of the week, 1 = Monday (default every day)")
            op.add_argument("--timezone", help="default: Waymark's reader time zone")
            op.add_argument("--every", metavar="6h|2d", help="a fixed interval instead of a time of day")
            op.add_argument("--name")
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
    ops.add_parser("stop", help="stop a run; what it did stays done").add_argument("run")
    ungrant = ops.add_parser("ungrant", help="take a schedule's grant away; one that needs it is turned off")
    ungrant.add_argument("schedule")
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
    interval, days = plan.get("interval"), plan.get("days") or []
    often = f"every {interval['every']} {interval['unit']}" if interval else f"{'every day' if len(days) == 7 else 'on days ' + ', '.join(map(str, days)) + ' of the week'} at {plan['time']}"
    lines = [f"Scheduled: {plan['name']}", f"  {often} ({plan['timezone']})" + (f"; next: {next_run(plan['nextAt'], plan['timezone'])}" if plan.get("nextAt") else "")]
    if saved.get("rule"):
        lines.append(f"  Watch for {saved['rule']}")
    lines += ["  It runs while Waymark is open.", f"  What it finds: {saved['resultCommand']}"]
    if "alerts" in saved:
        lines.append("  " + saved["alerts"]["message"])
    return "\n".join(lines)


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
    return {**receipt, **list_summary(receipt)}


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


def found_text(report: dict[str, Any]) -> list[str]:
    """The sentence of a strategy and the tables one reads, each value with its name; those behind them are left to --format."""
    lines = [report["summary"], *list_lines(report)]
    for table in report.get("blocks") or []:
        rows, columns = table.get("rows") or [], table.get("columns") or []
        if table.get("detail") or not columns:
            continue
        total = table.get("total", len(rows))
        lines += ["", f"{table.get('title', '')} ({total})"]
        linked, above = [column for column in columns if column.get("link")], set()
        for row in rows[:PREVIEW_ROWS]:
            # Two links in a row have the name of their column; one that stood in the row before, such as that of the topic, is not repeated.
            links = {row[column["link"]]: column.get("label") or column["key"] for column in reversed(linked) if row.get(column["link"])}
            shown = [f"\n    {name + ' ' if len(linked) > 1 else ''}{link}" for link, name in reversed(links.items()) if len(linked) == 1 or link not in above]
            above = set(links)
            # The first column says what the row is about. A passage gets lines of its own.
            values = [(column.get("label") or column["key"], cell(row.get(column["key"]))) for column in columns if column["key"] != "text"]
            lines.append("  " + " · ".join(value if i == 0 else f"{label} {value}" for i, (label, value) in enumerate(values) if value) + "".join(shown))
            if row.get("text") and any(column["key"] == "text" for column in columns):
                lines += [f"    | {line}" for line in cell(row["text"], 1200).splitlines()]
        if total > min(len(rows), PREVIEW_ROWS):
            lines.append(f"  … {total - min(len(rows), PREVIEW_ROWS)} more")
    return lines


def receipt_text(receipt: dict[str, Any]) -> str:
    if receipt.get("report"):
        apart = [table["title"] for table in receipt["report"].get("blocks") or [] if table.get("apart")]
        said = f"All of it, {', '.join(apart)} on a sheet of its own" if apart else "All it read, one row each"
        return "\n".join(found_text(receipt["report"]) + ["", f"{said}: waymark recipes runs --run {receipt['run']} --out found.{'xlsx' if apart else 'csv'}"])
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
    return "\n".join(lines)


def sites_text(sites: list[str]) -> str:
    return ", ".join(sites[:2]) + (f" +{len(sites) - 2}" if len(sites) > 2 else "")


def wait_for(client: Any, receipt: dict[str, Any]) -> dict[str, Any]:
    seen = receipt.get("phase")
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


def every(value: str, start: str) -> dict[str, Any]:
    unit = {"h": "hours", "d": "days"}.get(value[-1:])
    if not unit or not value[:-1].isdigit():
        raise SystemExit("--every: a number of hours or days, e.g. 6h or 2d")
    return {"unit": unit, "every": int(value[:-1]), "anchor": start}


def recipes(client: Any, args: argparse.Namespace, as_json: bool) -> Any:
    op = args.operation or "list"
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
        if receipt.get("report") or args.id.startswith("watch."):
            return {**receipt_json(receipt), "alerts": MANUAL} if as_json else receipt_text(receipt) + "\n" + MANUAL["message"]
        return receipt_json(receipt) if as_json else receipt_text(receipt)
    if op == "schedule":
        body = {"inputs": inputs_of(args), "profile": args.profile, "grant": args.grant, "time": args.time, "days": [int(day) for day in args.days.split(",")],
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
        return receipt_json(receipt) if as_json else receipt_text(receipt)
    if op == "stop":
        return client.api(f"recipes/runs/{quote(args.run)}/stop", {})
    if op == "ungrant":
        return client.api(f"recipes/schedules/{quote(args.schedule)}/grant", {"effect": None, "via": "cli"})
    values = dict(item.partition("=")[::2] for item in args.value)
    body = {"script": args.script, "id": args.id, "name": args.name, "inputs": args.keep.split(",") if args.keep else None, "values": values or None, "via": "cli"}
    return client.api("recipes/from-script", {key: value for key, value in body.items() if value is not None})
