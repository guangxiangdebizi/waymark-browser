"""CLI transport for the same local schedule API as the cockpit."""
import json
import re
import subprocess
from pathlib import Path
from urllib.parse import urlencode
from .. import app, os_schedules
from ..cli_input import json_source
from ..client import WaymarkError
from .watch_receipt import MANUAL, describe_watches, saved_schedule

ID = r"[a-fA-F0-9-]{1,36}"


def os_entries(args):
    """Schedules that the operating system starts. Needs no running Waymark."""
    if args.operation == "install":
        return os_schedules.install(args.id, args.app_dir, args.until, args.data)
    if args.operation == "installed":
        return {"entries": os_schedules.installed()}
    if args.all == bool(args.id):
        raise SystemExit("schedules uninstall: name one schedule, or --all")
    return {"uninstalled": os_schedules.uninstall(None if args.all else args.id)}


WAYS = {"inTurn": "In turn, oldest first", "recent": "Daily, 4.5 h after an entry", "rateAge2": "Rate x age^2 (used)"}


def replay(args):
    """Runs src/app/replay.ts of the installed app. Needs no running Waymark."""
    directory = app.find_app_dir(args.app_dir)
    if not directory:
        raise SystemExit("Waymark app not found. Install it with `waymark setup`, or pass --app-dir / set WAYMARK_APP_DIR.")
    file = Path(args.file).expanduser().resolve() if args.file else directory / "examples" / "adaptive-replay.json"
    done = subprocess.run([app.tool("node") or "node", str(directory / "dist" / "app" / "replay.js"), str(file), *([str(args.visits)] if args.visits else [])],
                          cwd=directory, capture_output=True, text=True, encoding="utf-8", timeout=120)
    try:
        found = json.loads(done.stdout.strip().splitlines()[-1])
    except (IndexError, ValueError):
        raise WaymarkError(f"The replay gave no answer: {done.stderr.strip()[-500:]}", code="ERROR") from None
    if "error" in found:
        raise WaymarkError(f"{file.name}: {found['error']}", code="USAGE")
    if args.json:
        return found
    rows = [f"{'':30}{'visits':>8}{'mean delay':>12}{'within 24 h':>13}{'useful':>8}{'longest age':>13}"]
    rows += [f"{WAYS[way['way']]:30}{way['visits']:>8}{way['meanDelayHours']:>10.1f} h{way['seenWithin24h']:>12.0%} {way['usefulVisits']:>7.0%}{way['longestAgeDays']:>11.1f} d" for way in found["ways"]]
    return "\n".join(rows)


def run_receipt(plan, report, *, accepted=False):
    """Point to the schedule result while it runs, and to the recipe receipt once written."""
    run = report.get("run")
    if not isinstance(run, str) or not re.fullmatch(ID, run):
        return report
    if accepted or report.get("status") == "running":
        return {**report, "runKind": "schedule", "checkAfterSeconds": 60,
                "resultCommand": f"waymark schedules runs {plan} --run {run}"}
    if report.get("mode") == "recipe":
        result = report.get("result")
        nested = result if isinstance(result, dict) else {}
        receipt = report.get("recipeRun") or nested.get("recipeRun") or nested.get("run")
        if isinstance(receipt, str) and re.fullmatch(ID, receipt):
            return {**report, "recipeRun": receipt, "receiptCommand": f"waymark recipes runs --run {receipt}"}
    return report


def schedules(client, args):
    op = args.operation
    if op == "list":
        found, known = client.api("schedules"), os_schedules.entries()
        if "items" in found:
            found = {**found, "items": describe_watches(client, found["items"])}
        for item in found.get("items", []):
            if item["id"] in known:
                item["startedBy"] = known[item["id"]]["system"]
        return found
    if op == "pace":
        query = {key: value for key, value in (("profile", args.profile), ("sites", ",".join(args.sites))) if value}
        return client.api("pacing" + ("?" + urlencode(query) if query else ""))
    if op == "tracks":
        return client.api("tracks")
    if op == "pool":
        return client.api("tracks/pool", {"pool": json_source(None, args.file, "pool"), "enable": args.enable})
    if op == "track":
        return client.api("tracks", {"cohort": args.cohort, "metric": args.metric, "take": args.take})
    path = "schedules"
    if op != "create":
        if not re.fullmatch(ID, args.id):
            raise SystemExit("invalid schedule id")
        if op == "results":
            return client.api(f"tracks/{args.id}?round={args.round}")
        path += "/" + args.id
    if op in ("create", "edit"):
        plan = json_source(None, args.file, "schedule")
        if not isinstance(plan, dict):
            raise SystemExit("schedule must be a JSON object")
        if op == "edit":
            plan["revision"] = args.revision
        saved = client.api(path, plan)
        return saved_schedule(client, saved) if plan.get("recipe") else saved
    if op == "runs":
        if args.run is not None and not re.fullmatch(ID, args.run):
            raise SystemExit("invalid run id")
        if args.format:
            return client.call("schedules", {"action": "runs", "id": args.id, "format": args.format} if args.run is None
                               else {"action": "run_result", "id": args.id, "run": args.run, "format": args.format})
        if args.run is None:
            found = client.api(path + "/runs")
            if "runs" in found:
                return {**found, "runs": [run_receipt(args.id, run) for run in found["runs"]]}
            return found
        return run_receipt(args.id, client.api(path + "/runs/" + args.run))
    if op in ("enable", "disable"):
        return client.api(path + "/enabled", {"enabled": op == "enable"})
    if op == "review":
        return client.api(path + "/review", {"run": args.run_id, "decision": args.decision})
    done = client.api(path + "/" + op, {})
    if op == "restore":
        return saved_schedule(client, done)
    if op == "run":
        return run_receipt(args.id, {**done, "alerts": MANUAL}, accepted=True) if done.get("run") else done
    if op == "remove" and args.id in os_schedules.entries():
        os_schedules.uninstall(args.id)  # it would ask every hour for a schedule that is gone
    return done
